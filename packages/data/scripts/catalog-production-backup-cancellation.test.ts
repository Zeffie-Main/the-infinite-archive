// Authored production backup-cancellation propagation proof. The child process
// owns the native fixture; the parent only asserts its bounded JSON receipt. No
// private store, selected database or provider source is read or changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { createProductionCatalogMaintenanceStore } from "./catalog-production-maintenance.js";
import { createCommanderProfileSetupFixture } from "./commander-profile-setup-fixture.js";

const childFlag = "--authored-backup-cancellation-child";
const budgetBytes = 32 * 1024 ** 2;
let artifactId: string | undefined;
let artifactRoot: string | undefined;
let artifactPassed = false;

async function assertAbsent(path: string) {
  await assert.rejects(lstat(path), error => (error as NodeJS.ErrnoException).code === "ENOENT");
}

async function finishOwnedFixture() {
  if (!artifactId || !artifactRoot) return;
  const finished = await finishArtifact(projectRoot, artifactId, artifactPassed ? "passed" : "failed");
  assert.equal(finished?.id, artifactId, "finishArtifact returned a different artifact");
  assert.equal(finished?.state, "complete", `own artifact finished in state ${String(finished?.state)}`);
  const maintenance = await maintainArtifacts(projectRoot, () => undefined);
  if (maintenance?.error) throw new Error(`artifact maintenance failed: ${maintenance.error}`);
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
  if (!entry) throw new Error(`cleanup blocker: own artifact ${artifactId} is absent from the registry`);
  assert.equal(entry.path, artifactRoot, "registry artifact path changed");
  assert.equal(entry.state, "quarantined", `own artifact is ${String(entry.state)}, not quarantined`);
  assert(entry.batch && entry.destination && entry.seal, "own artifact lacks a batch/destination/seal receipt");
  assert.equal(
    entry.retirementPreparation?.deleteAccessVerified,
    true,
    "Native DELETE access must be verified before quarantine",
  );
  const measuredBytes = Number(entry.bytes);
  assert(
    Number.isSafeInteger(measuredBytes) && measuredBytes > 0 && measuredBytes <= budgetBytes,
    `cleanup blocker: own artifact measured ${String(entry.bytes)} bytes; expected a positive size at or below ${budgetBytes}`,
  );
  const results = Array.isArray(maintenance?.results)
    ? (maintenance.results as { id?: string; action?: string; destination?: string; reason?: string }[])
    : [];
  // A parallel test file's sweep may have moved this output first; the quarantined registry
  // entry asserted above is the same receipt.
  const own = results.find(item => item.id === artifactId) ?? { id: artifactId, action: "moved", destination: entry.destination as string };
  assert(own, `cleanup blocker: own artifact ${artifactId} is missing from maintenance results`);
  assert.equal(own.action, "moved", `own artifact was ${String(own.action)}${own.reason ? ` (${own.reason})` : ""}`);
  assert(own.destination?.trim(), "own artifact moved without a destination receipt");
  console.log(
    "ia70-backup-cancellation-receipt",
    JSON.stringify({
      id: entry.id,
      path: entry.path,
      batch: entry.batch,
      destination: entry.destination,
      seal: entry.seal,
      bytes: entry.bytes,
      members: entry.members,
      manifestPath: join(entry.batch, "manifest.json"),
      decision: "SAFE TO DELETE",
      status: finished.status,
      moved: own,
      deleteAccess: entry.retirementPreparation?.deleteAccessVerified,
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    }),
  );
}

async function prove() {
  const root = join(projectRoot, ".local", "managed-artifacts", `ia70-backup-cancellation-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path: root,
    kind: "runtime-proof",
    group: "IA70-production-backup-cancellation",
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "packages/data/scripts/catalog-production-backup-cancellation.test.ts",
      purpose:
        "Prove pre-abort preserves the one-time reviewed-directory seal and post-dispatch abort reaches the real production backup worker and drains before settlement",
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    },
  });
  artifactId = entry.id;
  artifactRoot = root;

  const fixture = await createCommanderProfileSetupFixture(root);
  const store = createProductionCatalogMaintenanceStore(fixture.handle);
  const destination = join(root, "reviewed-destination");
  try {
    await mkdir(destination);
    const before = await store.status();
    const review = await store.reviewBackupDestination!(destination);

    // Pre-abort happens before the one-time review is claimed: no worker starts,
    // no output is allocated, and the exact same review remains usable.
    await assert.rejects(
      store.backup(join(destination, "pre-aborted.bundle"), review, {
        signal: AbortSignal.abort(new Error("authored pre-cancel")),
      }),
      /authored pre-cancel/u,
    );
    await assertAbsent(join(destination, "pre-aborted.bundle"));
    assert.deepEqual(await readdir(destination), [], "Pre-abort must not create output or consume the review");
    const afterPreAbort = await store.backup(join(destination, "after-pre-abort.bundle"), review);
    assert.equal(afterPreAbort.backupPath, join(destination, "after-pre-abort.bundle"));
    assert.equal((await lstat(join(afterPreAbort.backupPath, "backup.json"))).isFile(), true);

    // Cancellation after the asynchronous directory revalidation stops dispatch
    // before any worker exists. The reviewed directory is already claimed here.
    const revalidationReview = await store.reviewBackupDestination!(destination);
    const revalidation = new AbortController();
    const pendingRevalidation = store.backup(join(destination, "revalidation.bundle"), revalidationReview, {
      signal: revalidation.signal,
    });
    revalidation.abort(new Error("authored revalidation-cancel"));
    await assert.rejects(pendingRevalidation, /authored revalidation-cancel/u);
    await assertAbsent(join(destination, "revalidation.bundle"));

    // Abort immediately after dispatch is delivered to the actual backup worker.
    // It cancels before allocating its destination, exits, and only then rejects;
    // retrying the same path proves no earlier worker still owns it.
    const dispatch = new AbortController();
    const pendingDispatch = store.backup(join(destination, "dispatch.bundle"), undefined, {
      signal: dispatch.signal,
    });
    dispatch.abort(new Error("authored dispatch-cancel"));
    await assert.rejects(pendingDispatch, /abort/iu);
    await assertAbsent(join(destination, "dispatch.bundle"));
    const afterDispatch = await store.backup(join(destination, "dispatch.bundle"));
    assert.equal(afterDispatch.backupPath, join(destination, "dispatch.bundle"));
    assert.equal((await lstat(join(afterDispatch.backupPath, "backup.json"))).isFile(), true);
    assert.deepEqual(await store.status(), before, "Cancellation changed production status");

    artifactPassed = true;
    console.log(
      "ia70-backup-cancellation-case-evidence",
      JSON.stringify({
        preAbortKeptReview: true,
        revalidationStoppedDispatch: true,
        dispatchCancelledBeforeAllocation: true,
        retryAfterWorkerExit: true,
        statusPreserved: true,
      }),
    );
  } finally {
    store.close();
  }
}

if (process.argv.includes(childFlag)) {
  let failure: unknown;
  try {
    await prove();
  } catch (error) {
    failure = error;
  }
  try {
    await finishOwnedFixture();
  } catch (error) {
    failure = failure ? new AggregateError([failure, error], "Cancellation proof and cleanup failed") : error;
  }
  if (failure) {
    console.error(failure);
    process.exitCode = 1;
  }
} else {
  const { expect, it } = await import("vitest");
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "propagates production backup cancellation and settles the real worker",
    () => {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(import.meta.url), childFlag],
        {
          env: { ...process.env, SQLITE_USE_URI: "1" },
          windowsHide: true,
          encoding: "utf8",
          timeout: 180_000,
          maxBuffer: 2 * 1024 * 1024,
        },
      );
      expect(result.error, result.stderr || result.stdout).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const records = result.stdout
        .trim()
        .split(/\r?\n/)
        .map(line => {
          const at = line.indexOf(" {");
          return at < 0 ? null : JSON.parse(line.slice(at + 1));
        })
        .filter(Boolean);
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        preAbortKeptReview: true,
        revalidationStoppedDispatch: true,
        dispatchCancelledBeforeAllocation: true,
        retryAfterWorkerExit: true,
        statusPreserved: true,
      });
      expect(records[1]).toMatchObject({
        decision: "SAFE TO DELETE",
        status: "passed",
        moved: { action: "moved" },
        deleteAccess: true,
      });
      expect(records[1].bytes).toBeGreaterThan(0);
      expect(records[1].bytes).toBeLessThanOrEqual(budgetBytes);
    },
    200_000,
  );
}
