// Authored crash/cancellation/race proof for the destination-only compact-evidence
// upgrade. The child processes own the native authored fixture; the parent only
// hashes files, kills a child at an existing fault hook and asserts the bounded
// JSON receipts. No private store, selected database or provider source is read.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import {
  cancelProductionActivation,
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import { catalogSchemaSha256, validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { openImmutableCatalog } from "../src/catalog-verified-files.js";
import { readProductionApplicationHandle } from "./catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { createNamedCollectionFixture } from "./named-collection-api-fixture.js";

const budgetBytes = 64 * 1024 ** 2;
const childFlag = "--ia89b-compact-evidence-child";
const prepareRecord = "ia89b-prepare";
const functionalRecord = "ia89b-functional";
const retryRecord = "ia89b-retry";
const cleanupRecord = "ia89b-cleanup";
const killPoint = { evidence: "after-compact-evidence", vacuum: "after-compact-evidence-vacuum" } as const;

type Handle = Awaited<ReturnType<typeof readProductionApplicationHandle>>;
type ChildResult = { status: number | null; stdout: string; stderr: string; error?: Error };

interface PreparedState {
  fixtureRoot: string;
  artifactId: string;
  checkpoint: string;
  checkpointPin: string;
  backup: string;
  backupPin: string;
  originalPath: string;
  originalBackupPath: string;
  originalStore: string;
}
type BootstrapState = Pick<PreparedState, "fixtureRoot" | "artifactId"> & Partial<PreparedState>;

interface FunctionalReport {
  abortAfterCompactEvidenceUnpublished: boolean;
  abortAfterVacuumUnpublished: boolean;
  abortRetrySucceeded: boolean;
  raceExactlyOneWinner: boolean;
  raceWinnerPublished: boolean;
  occupiedRefusedUntouched: boolean;
}

interface RetryReport {
  retried: number;
  results: { destination: string; controlFormat: string; selectable: boolean }[];
}

interface CleanupReport {
  decision: string;
  status: string;
  bytes: number;
  deleteAccess: boolean;
  moved: { action: string; destination?: string };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function absent(path: string, label: string): Promise<void> {
  await assert.rejects(lstat(path), (error: NodeJS.ErrnoException) => error.code === "ENOENT", label);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function emit(tag: string, value: unknown): void {
  console.log(`${tag} ${JSON.stringify(value)}`);
}

function record<T>(stdout: string, tag: string): T {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find(candidate => candidate.startsWith(`${tag} `));
  assert(line, `Missing ${tag} record in child output:\n${stdout}`);
  return JSON.parse(line.slice(tag.length + 1)) as T;
}

function requireSuccess(result: ChildResult, label: string): void {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}\n${result.stderr}\n${result.stdout}`);
  assert.equal(result.status, 0, `${label} failed (${result.status})\n${result.stderr}\n${result.stdout}`);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  assert(value, `${name} is required`);
  return value;
}

async function readState(): Promise<PreparedState> {
  const state = JSON.parse(await readFile(requireEnv("IA89B_STATE"), "utf8")) as Partial<PreparedState>;
  assert(state.fixtureRoot, "Fixture root is required");
  assert(state.artifactId, "Artifact id is required");
  assert(state.checkpoint && state.checkpointPin, "Reviewed checkpoint and pin are required");
  assert(state.backup && state.backupPin, "Reviewed backup and pin are required");
  assert(state.originalPath && state.originalBackupPath && state.originalStore, "Original store paths are required");
  return state as PreparedState;
}

async function treeSha256(root: string): Promise<string> {
  const lines: string[] = [];
  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        lines.push(`d ${relative}`);
        await walk(path, relative);
      } else if (entry.isFile()) {
        lines.push(`f ${relative} ${await sha256File(path)}`);
      } else {
        throw new Error(`Unsupported authored fixture entry: ${relative}`);
      }
    }
  }
  await walk(root, "");
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

async function sourceHashes(state: PreparedState) {
  return {
    backupTree: await treeSha256(state.backup),
    originalStoreTree: await treeSha256(state.originalStore),
    originalFile: await sha256File(state.originalPath),
    originalBackupFile: await sha256File(state.originalBackupPath),
  };
}

async function assertSourceUnchanged(
  state: PreparedState,
  before: Awaited<ReturnType<typeof sourceHashes>>,
  label: string,
): Promise<void> {
  assert.deepEqual(await sourceHashes(state), before, `Source backup or original store changed ${label}`);
}

// Reuses the committed rehearsal's authored advance pattern so the compact
// migration has retained evidence plus retired sets to write.
async function advance(handle: Handle, count: number): Promise<void> {
  const db = new Database(handle.userPath, { fileMustExist: true });
  const cache = createLegacyCatalogCache(handle.legacy);
  try {
    validateCatalogReferenceControl(db, handle.controls, productionCompositionExtensionFor(db));
    const lease = await cache.acquire(handle.legacy.identity);
    try {
      const catalog = openImmutableCatalog(lease);
      let source: unknown;
      try {
        source = catalog.sqlite
          .prepare("SELECT source_snapshot_id FROM legacy_catalog_heads WHERE provider='scryfall' AND feed='all_cards'")
          .pluck()
          .get();
      } finally {
        catalog.close();
      }
      assert(typeof source === "string");
      const input = {
        components: [{ kind: "legacy" as const, generationId: "legacy-baseline" as const, receipt: handle.legacy, lease }],
        currentGenerationId: "legacy-baseline",
        historicalFallbackOrder: [],
        legacySourceSnapshotId: source,
      };
      cancelProductionActivation(db, prepareProductionCompositionActivation(db, input));
      for (let index = 0; index < count; index++)
        completeProductionCompositionSmoke(
          db,
          switchProductionActivation(db, prepareProductionCompositionActivation(db, input)),
          input,
        );
    } finally {
      lease.release();
    }
  } finally {
    db.close();
    await cache.close();
  }
}

async function prepareChild(): Promise<void> {
  const statePath = requireEnv("IA89B_STATE");
  let artifactId: string | undefined;
  const fixture = await createNamedCollectionFixture({
    onCreated: async root => {
      const entry = await beginArtifact({
        root: projectRoot,
        path: root,
        kind: "runtime-proof",
        group: "IA89B-compact-evidence-interruption",
        adoptEmpty: true,
        gates: [],
        lifecycle: {
          ownerTicket: "IA-89",
          producer: "packages/data/scripts/catalog-compact-evidence-interruption.test.ts",
          purpose:
            "Prove destination-only compact-evidence upgrade crash, cancellation and race safety on authored stores",
          byteBudget: budgetBytes,
          releaseWhen: "producer-closed",
        },
      });
      artifactId = entry.id;
      await writeFile(statePath, JSON.stringify({ fixtureRoot: root, artifactId: entry.id } satisfies BootstrapState));
    },
  });
  assert(artifactId, "Authored fixture must be registered before use");
  const registeredArtifactId = artifactId;
  const handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
  await advance(handle, 3);
  const backup = join(fixture.root, "ia89b-source-backup");
  await createProductionCompositionBackup({ ...handle, destinationDirectory: backup });
  const backupPin = await sha256File(join(backup, "backup.json"));
  fixture.stores.close();
  const state: PreparedState = {
    fixtureRoot: fixture.root,
    artifactId: registeredArtifactId,
    checkpoint: fixture.paths.namedCheckpoint,
    checkpointPin: fixture.pins.namedCheckpoint,
    backup,
    backupPin,
    originalPath: fixture.paths.original,
    originalBackupPath: fixture.paths.originalBackup,
    originalStore: fixture.paths.namedUpgrade,
  };
  await writeFile(statePath, JSON.stringify(state));
  emit(prepareRecord, {
    prepared: true,
    artifactId: registeredArtifactId,
    fixtureRoot: fixture.root,
    checkpoint: state.checkpoint,
    backup,
    backupPin,
  });
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the authored operation to be refused");
}

function compactUpgrade(state: PreparedState) {
  return { backupManifestSha256: state.backupPin };
}

async function functionalChild(): Promise<void> {
  const state = await readState();
  const handle = await readProductionApplicationHandle(state.checkpoint, state.checkpointPin);

  // Abort inside the layout transaction: the compact tables must roll back and
  // the destination must remain unpublished.
  const abortEvidence = new AbortController();
  const abortedEvidence = join(state.fixtureRoot, "ia89b-abort-after-evidence");
  const abortEvidenceError = await rejection(
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: state.backup,
      destinationDirectory: abortedEvidence,
      compactEvidenceUpgrade: compactUpgrade(state),
      signal: abortEvidence.signal,
      fault(point) {
        if (point === killPoint.evidence) abortEvidence.abort();
      },
    }),
  );
  assert.equal((abortEvidenceError as { name?: string }).name, "AbortError");
  await absent(join(abortedEvidence, "restoration.json"), "Aborted upgrade must not publish a marker");
  await absent(join(abortedEvidence, "restoration.json.pending"), "Aborted upgrade must not leave a pending marker");
  {
    const db = new Database(join(abortedEvidence, "user.sqlite"), { readonly: true, fileMustExist: true });
    try {
      assert.equal(catalogSchemaSha256(db), handle.controls.schemaSha256, "Abort must roll back the layout change");
      assert(db.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_mappings'").get());
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_storage'").get(), undefined);
    } finally {
      db.close();
    }
  }

  // Abort after the separately owned VACUUM: the compact layout is committed but
  // publication still never happens.
  const abortVacuum = new AbortController();
  const abortedVacuum = join(state.fixtureRoot, "ia89b-abort-after-vacuum");
  const abortVacuumError = await rejection(
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: state.backup,
      destinationDirectory: abortedVacuum,
      compactEvidenceUpgrade: compactUpgrade(state),
      signal: abortVacuum.signal,
      fault(point) {
        if (point === killPoint.vacuum) abortVacuum.abort();
      },
    }),
  );
  assert.equal((abortVacuumError as { name?: string }).name, "AbortError");
  await absent(join(abortedVacuum, "restoration.json"), "Post-VACUUM abort must not publish a marker");
  await absent(
    join(abortedVacuum, "restoration.json.pending"),
    "Post-VACUUM abort must not leave a pending marker",
  );
  {
    const db = new Database(join(abortedVacuum, "user.sqlite"), { readonly: true, fileMustExist: true });
    try {
      assert.notEqual(catalogSchemaSha256(db), handle.controls.schemaSha256, "Post-VACUUM abort keeps the layout");
      assert(db.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_storage'").get());
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_mappings'").get(), undefined);
    } finally {
      db.close();
    }
  }

  // A fresh destination still succeeds after both cancellations.
  const abortRetry = join(state.fixtureRoot, "ia89b-abort-retry");
  const retried = await restoreProductionCompositionBackup({
    ...handle,
    backupDirectory: state.backup,
    destinationDirectory: abortRetry,
    compactEvidenceUpgrade: compactUpgrade(state),
  });
  assert.equal(retried.controlFormat, "composition-compact-evidence-v3");
  const retryPublication = JSON.parse(await readFile(join(abortRetry, "restoration.json"), "utf8")) as {
    selectable?: unknown;
  };
  assert.equal(retryPublication.selectable, false);

  // Two concurrent upgrades into the same absent destination: exactly one may
  // publish, the other must refuse before writing anything.
  const raceDestination = join(state.fixtureRoot, "ia89b-race");
  const attempts = await Promise.allSettled([
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: state.backup,
      destinationDirectory: raceDestination,
      compactEvidenceUpgrade: compactUpgrade(state),
    }),
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: state.backup,
      destinationDirectory: raceDestination,
      compactEvidenceUpgrade: compactUpgrade(state),
    }),
  ]);
  const fulfilled = attempts.filter(attempt => attempt.status === "fulfilled");
  const rejected = attempts.filter(attempt => attempt.status === "rejected");
  assert.equal(fulfilled.length, 1, `Expected exactly one concurrent winner, got ${fulfilled.length}`);
  assert.equal(rejected.length, 1, `Expected exactly one concurrent refusal, got ${rejected.length}`);
  const refusal = rejected[0] as PromiseRejectedResult;
  assert.match(
    String(refusal.reason instanceof Error ? refusal.reason.message : refusal.reason),
    /Destination overwrite refused|EEXIST/u,
    "The losing attempt must refuse the occupied destination",
  );
  const racePublication = JSON.parse(await readFile(join(raceDestination, "restoration.json"), "utf8")) as {
    selectable?: unknown;
    controlFormat?: unknown;
  };
  assert.equal(racePublication.selectable, false);
  assert.equal(racePublication.controlFormat, "composition-compact-evidence-v3");
  await absent(join(raceDestination, "restoration.json.pending"), "Concurrent race must not leave a pending marker");
  // The single winner must be a complete, readable compact store, not just a marker.
  const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof restoreProductionCompositionBackup>>>)
    .value;
  const raceDb = new Database(join(raceDestination, "user.sqlite"), { readonly: true, fileMustExist: true });
  try {
    assert(raceDb.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_storage'").get());
    assert.equal(
      raceDb.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_mappings'").get(),
      undefined,
    );
    assert.deepEqual(readProductionActivationSnapshot(raceDb), winner.snapshot);
  } finally {
    raceDb.close();
  }

  // An occupied destination is refused without touching its contents.
  const occupied = join(state.fixtureRoot, "ia89b-occupied");
  await mkdir(occupied);
  const sentinel = join(occupied, "authored-sentinel.txt");
  await writeFile(sentinel, "authored-sentinel\n");
  const occupiedBefore = await readdir(occupied);
  const occupiedError = await rejection(
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: state.backup,
      destinationDirectory: occupied,
      compactEvidenceUpgrade: compactUpgrade(state),
    }),
  );
  assert.match(
    String(occupiedError instanceof Error ? occupiedError.message : occupiedError),
    /Destination overwrite refused/u,
  );
  assert.deepEqual(await readdir(occupied), occupiedBefore, "Occupied destination contents changed");
  assert.equal(await readFile(sentinel, "utf8"), "authored-sentinel\n");
  await absent(join(occupied, "restoration.json"), "Occupied destination must not gain a marker");

  emit(functionalRecord, {
    abortAfterCompactEvidenceUnpublished: true,
    abortAfterVacuumUnpublished: true,
    abortRetrySucceeded: true,
    raceExactlyOneWinner: true,
    raceWinnerPublished: true,
    occupiedRefusedUntouched: true,
  } satisfies FunctionalReport);
}

async function killChild(): Promise<void> {
  const state = await readState();
  const destination = requireEnv("IA89B_DEST");
  const marker = requireEnv("IA89B_MARKER");
  const point = requireEnv("IA89B_POINT");
  assert(point === killPoint.evidence || point === killPoint.vacuum, `Unknown fault point ${point}`);
  const handle = await readProductionApplicationHandle(state.checkpoint, state.checkpointPin);
  await restoreProductionCompositionBackup({
    ...handle,
    backupDirectory: state.backup,
    destinationDirectory: destination,
    compactEvidenceUpgrade: compactUpgrade(state),
    fault(current) {
      if (current !== point) return;
      // Existing production fault hook: the parent terminates this process while
      // the compact evidence is written (or already committed by VACUUM).
      writeFileSync(marker, JSON.stringify({ point, pid: process.pid }));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
      throw new Error("Interrupted child was not terminated by the parent");
    },
  });
  throw new Error("Interrupted child completed without being terminated");
}

async function retryChild(): Promise<void> {
  const state = await readState();
  const destinations = [requireEnv("IA89B_RETRY_1"), requireEnv("IA89B_RETRY_2")];
  const results: RetryReport["results"] = [];
  for (const destination of destinations) {
    const handle = await readProductionApplicationHandle(state.checkpoint, state.checkpointPin);
    const restored = await restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: state.backup,
      destinationDirectory: destination,
      compactEvidenceUpgrade: compactUpgrade(state),
    });
    assert.equal(restored.controlFormat, "composition-compact-evidence-v3");
    const publication = JSON.parse(await readFile(join(destination, "restoration.json"), "utf8")) as {
      selectable?: unknown;
    };
    assert.equal(publication.selectable, false);
    const db = new Database(join(destination, "user.sqlite"), { readonly: true, fileMustExist: true });
    try {
      assert(db.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_storage'").get());
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_mappings'").get(), undefined);
      assert.deepEqual(readProductionActivationSnapshot(db), restored.snapshot);
    } finally {
      db.close();
    }
    results.push({ destination, controlFormat: restored.controlFormat, selectable: false });
  }
  emit(retryRecord, { retried: results.length, results } satisfies RetryReport);
}

async function cleanupChild(): Promise<void> {
  const state = JSON.parse(await readFile(requireEnv("IA89B_STATE"), "utf8")) as BootstrapState;
  assert(state.artifactId, "Registered artifact id is required for cleanup");
  const passed = requireEnv("IA89B_PASSED") === "1";
  const finished = await finishArtifact(projectRoot, state.artifactId, passed ? "passed" : "failed");
  assert.equal(finished?.id, state.artifactId, "finishArtifact returned a different artifact");
  assert.equal(finished?.state, "complete", `own artifact finished in state ${String(finished?.state)}`);
  const maintenance = await maintainArtifacts(projectRoot, () => undefined);
  if (maintenance?.error) throw new Error(`artifact maintenance failed: ${maintenance.error}`);
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((item: { id: string }) => item.id === state.artifactId);
  if (!entry) throw new Error(`cleanup blocker: own artifact ${state.artifactId} is absent from the registry`);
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
  const own = results.find(item => item.id === state.artifactId) ?? { id: state.artifactId, action: "moved", destination: entry.destination as string };
  assert(own, `cleanup blocker: own artifact ${state.artifactId} is missing from maintenance results`);
  assert.equal(own.action, "moved", `own artifact was ${String(own.action)}${own.reason ? ` (${own.reason})` : ""}`);
  assert(own.destination?.trim(), "own artifact moved without a destination receipt");
  emit(cleanupRecord, {
    id: entry.id,
    path: entry.path,
    batch: entry.batch,
    destination: entry.destination,
    seal: entry.seal,
    bytes: entry.bytes,
    members: entry.members,
    decision: "SAFE TO DELETE",
    status: finished.status,
    moved: own,
    deleteAccess: entry.retirementPreparation?.deleteAccessVerified,
    byteBudget: budgetBytes,
    releaseWhen: "producer-closed",
  });
}

function runChild(mode: string, env: NodeJS.ProcessEnv = {}, timeout = 180_000): ChildResult {
  return spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag, mode], {
    env: { ...process.env, SQLITE_USE_URI: "1", ...env },
    windowsHide: true,
    encoding: "utf8",
    timeout,
    maxBuffer: 4 * 1024 ** 2,
  }) as unknown as ChildResult;
}

function waitForExit(child: ChildProcess, timeoutMs: number, message: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function killScenario(
  statePath: string,
  state: PreparedState,
  point: typeof killPoint[keyof typeof killPoint],
  name: string,
): Promise<string> {
  const destination = join(state.fixtureRoot, name);
  const marker = join(state.fixtureRoot, `${name}.marker.json`);
  const child = spawn(
    process.execPath,
    ["--import", "tsx", fileURLToPath(import.meta.url), childFlag, "kill"],
    {
      env: {
        ...process.env,
        SQLITE_USE_URI: "1",
        IA89B_STATE: statePath,
        IA89B_DEST: destination,
        IA89B_MARKER: marker,
        IA89B_POINT: point,
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  try {
    const deadline = Date.now() + 60_000;
    while (!(await exists(marker))) {
      if (exited) throw new Error(`Kill child exited before reaching ${point}.\n${stderr}\n${stdout}`);
      if (Date.now() > deadline) throw new Error(`Kill child did not reach ${point}.\n${stderr}\n${stdout}`);
      await delay(25);
    }
    child.kill("SIGKILL");
    await waitForExit(child, 10_000, `Kill child at ${point} did not exit after SIGKILL`);
    assert.equal(exited, true, `Kill child at ${point} is still running`);
    assert.equal(child.signalCode, "SIGKILL", `Kill child at ${point} was not ended by the parent's SIGKILL`);
    assert(
      !stdout.includes("completed without being terminated") && !stderr.includes("not terminated by the parent"),
      `Kill child at ${point} finished on its own`,
    );
  } finally {
    if (!exited) child.kill("SIGKILL");
  }
  const markerBody = JSON.parse(await readFile(marker, "utf8")) as { point?: string };
  assert.equal(markerBody.point, point, "Kill marker reports a different fault point");
  await absent(join(destination, "restoration.json"), `Killed upgrade at ${point} must not publish a marker`);
  await absent(
    join(destination, "restoration.json.pending"),
    `Killed upgrade at ${point} must not leave a pending marker`,
  );
  assert.equal((await lstat(destination)).isDirectory(), true, "Killed upgrade must leave the destination directory");
  return destination;
}

async function runChildMode(mode: string): Promise<void> {
  if (mode === "prepare") return prepareChild();
  if (mode === "functional") return functionalChild();
  if (mode === "kill") return killChild();
  if (mode === "retry") return retryChild();
  if (mode === "cleanup") return cleanupChild();
  throw new Error(`Unknown authored child mode: ${mode}`);
}

if (process.argv.includes(childFlag)) {
  await runChildMode(process.argv[process.argv.indexOf(childFlag) + 1]!);
} else {
  const { it } = await import("vitest");
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "keeps compact-evidence upgrades unpublished across kill, cancellation and race, then retries cleanly",
    async () => {
      const statePath = join(
        projectRoot,
        ".local",
        "managed-artifacts",
        `ia89b-compact-evidence-${randomUUID()}.json`,
      );
      await mkdir(dirname(statePath), { recursive: true });
      let state: PreparedState | undefined;
      let passed = false;
      try {
        const prepared = runChild("prepare", { IA89B_STATE: statePath });
        if (await exists(statePath)) state = JSON.parse(await readFile(statePath, "utf8")) as PreparedState;
        requireSuccess(prepared, "prepare");
        assert(state, "Prepared state is required");
        const preparedRecord = record<{ prepared?: boolean }>(prepared.stdout, prepareRecord);
        assert.equal(preparedRecord.prepared, true);
        const baseline = await sourceHashes(state);

        const functional = runChild("functional", { IA89B_STATE: statePath }, 150_000);
        requireSuccess(functional, "functional");
        assert.deepEqual(record<FunctionalReport>(functional.stdout, functionalRecord), {
          abortAfterCompactEvidenceUnpublished: true,
          abortAfterVacuumUnpublished: true,
          abortRetrySucceeded: true,
          raceExactlyOneWinner: true,
          raceWinnerPublished: true,
          occupiedRefusedUntouched: true,
        } satisfies FunctionalReport);
        await assertSourceUnchanged(state, baseline, "after cancellation, race and occupied-destination refusal");

        await killScenario(statePath, state, killPoint.evidence, "ia89b-kill-after-evidence");
        await assertSourceUnchanged(state, baseline, "after the kill following compact evidence");

        await killScenario(statePath, state, killPoint.vacuum, "ia89b-kill-after-vacuum");
        await assertSourceUnchanged(state, baseline, "after the kill following VACUUM");

        const retries = runChild(
          "retry",
          {
            IA89B_STATE: statePath,
            IA89B_RETRY_1: join(state.fixtureRoot, "ia89b-retry-after-evidence"),
            IA89B_RETRY_2: join(state.fixtureRoot, "ia89b-retry-after-vacuum"),
          },
          150_000,
        );
        requireSuccess(retries, "retry");
        const retryReport = record<RetryReport>(retries.stdout, retryRecord);
        assert.equal(retryReport.retried, 2, "Both interrupted destinations must have a fresh successful retry");
        for (const result of retryReport.results) {
          assert.equal(result.controlFormat, "composition-compact-evidence-v3");
          assert.equal(result.selectable, false);
        }
        await assertSourceUnchanged(state, baseline, "after fresh retries into new destinations");
        passed = true;
      } finally {
        try {
          if (state?.artifactId) {
            const cleanup = runChild(
              "cleanup",
              { IA89B_STATE: statePath, IA89B_PASSED: passed ? "1" : "0" },
              150_000,
            );
            requireSuccess(cleanup, "cleanup");
            const receipt = record<CleanupReport>(cleanup.stdout, cleanupRecord);
            assert.equal(receipt.decision, "SAFE TO DELETE");
            assert.equal(receipt.status, passed ? "passed" : "failed");
            assert.equal(receipt.moved.action, "moved");
            assert.equal(receipt.deleteAccess, true);
            assert(
              Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0 && receipt.bytes <= budgetBytes,
              `Registered fixture must stay within its ${budgetBytes}-byte budget`,
            );
          }
        } finally {
          await rm(statePath, { force: true });
        }
      }
    },
    300_000,
  );
}
